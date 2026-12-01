import { spawn, spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { spawnNativeGuarded } from './native-spawn.js';

function resolveSystemPsBinary(): string | null {
  if (fsSync.existsSync('/bin/ps')) return '/bin/ps';
  if (fsSync.existsSync('/usr/bin/ps')) return '/usr/bin/ps';
  return null;
}

export interface SupervisedCommandOptions {
  argv: string[];
  /** Linux native clients require a parent-lifetime pipe and launch handshake. */
  parentDeathGuard?: boolean;
  keepStdinOpen?: boolean;
  onStdout?: (chunk: string, send: (value: string | null) => void) => void;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxCaptureBytes?: number;
  signal?: AbortSignal;
  /**
   * Optional UTF-8 text delivered to the child's stdin pipe (then closed) so large or sensitive
   * prompts never hit OS ARG_MAX limits or appear in `ps` process listings.
   */
  stdin?: string;
  /**
   * Invoked synchronously immediately after `spawn()` returns `child.pid`, before yielding to the
   * event loop, so callers can persist local runtime dispatch records atomically.
   */
  onSpawn?: (pid: number) => void;
}

/**
 * Capture the OS process group ID and start timestamp (`lstart`) for a running process so
 * crash recovery can verify process identity and never signal a recycled or unrelated PID (Round 3 P0).
 */
export function readProcessGroupIdentitySync(
  pid: number,
): { pgid: number; startTime: string } | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (process.platform === 'win32') {
    // Round 4 P0: Never fabricate a constant startTime on Windows where PID reuse could
    // cause crash recovery to run `taskkill /T /F` against an unrelated process tree.
    return null;
  }
  try {
    const psBin = resolveSystemPsBinary();
    if (!psBin) return null;
    const res = spawnSync(psBin, ['-p', String(pid), '-o', 'pgid=,lstart='], {
      encoding: 'utf8',
      shell: false,
      timeout: 2_000,
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    });
    if (res.status !== 0 || !res.stdout) return null;
    const line = res.stdout.trim();
    const match = line.match(/^(\d+)\s+(.+)$/);
    if (!match) return null;
    const pgid = Number(match[1]);
    const startTime = match[2].trim();
    if (!Number.isInteger(pgid) || pgid <= 1 || !startTime) return null;
    return { pgid, startTime };
  } catch {
    return null;
  }
}

export type ProcessGroupIdentityStatus = 'match' | 'reused' | 'gone' | 'unverified_alive';

/**
 * Classify a POSIX process group against an expected OS `lstart` timestamp:
 * - `'match'`: `pgid` is live, is its own group leader, and matches `expectedStartTime` (safe to signal).
 * - `'reused'`: `pgid` is now held by a different process (`startTime` or `pgid` differs), which on POSIX
 *   proves the original process group has exited and been reaped (NEVER signal; safe to reclaim).
 * - `'gone'`: No live process exists in group `-pgid` (NEVER signal; safe to reclaim).
 * - `'unverified_alive'`: Leader could not be verified (e.g. leader exited leaving descendants, Windows, or `ps`
 *   unavailable) while a process group with that ID still exists (NEVER signal; do not reclaim mutating work).
 */
export function classifyProcessGroupIdentitySync(
  pgid: number,
  expectedStartTime: string,
): ProcessGroupIdentityStatus {
  if (!Number.isInteger(pgid) || pgid <= 1) return 'gone';
  if (!expectedStartTime || expectedStartTime === 'win32' || process.platform === 'win32') {
    return isProcessGroupAlive(pgid) ? 'unverified_alive' : 'gone';
  }
  const current = readProcessGroupIdentitySync(pgid);
  if (current) {
    if (current.pgid === pgid && current.startTime === expectedStartTime) {
      return 'match';
    }
    return 'reused';
  }
  return isProcessGroupAlive(pgid) ? 'unverified_alive' : 'gone';
}

/**
 * Return true iff `pgid > 1` is currently a live POSIX process group leader whose OS `lstart`
 * timestamp matches `expectedStartTime`. Never returns true on Windows or when `ps` fails,
 * times out, or finds no matching leader — guaranteeing we can NEVER signal an unrelated or
 * reused process group (Round 5 P0).
 */
export function verifyProcessGroupIdentitySync(
  pgid: number,
  expectedStartTime: string,
): boolean {
  return classifyProcessGroupIdentitySync(pgid, expectedStartTime) === 'match';
}

/**
 * Return true if the POSIX process group (`-pgid`) or Windows process (`pgid`) still has
 * at least one live process. Always rejects `pgid <= 1` (prevents POSIX `-1` broadcast).
 */
export function isProcessGroupAlive(pgid: number | undefined): boolean {
  if (!pgid || !Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    if (process.platform === 'win32') {
      process.kill(pgid, 0);
    } else {
      process.kill(-pgid, 0);
    }
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * Terminate a detached runner process group (`-pgid` on POSIX, `taskkill /T /F` on Windows)
 * and wait until the kernel reports the process group is gone (Round 2 P1 #4, Round 3 P0).
 * Always refuses `pgid <= 1` so POSIX broadcast `-1` can never be sent.
 * Returns `true` iff the original process group is confirmed dead.
 */
export async function terminateProcessGroup(
  pgid: number,
  graceMs = 1_000,
  expectedStartTime?: string,
): Promise<boolean> {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  if (expectedStartTime) {
    const status = classifyProcessGroupIdentitySync(pgid, expectedStartTime);
    if (status === 'gone' || status === 'reused') return true;
    if (status !== 'match') return false;
  }
  if (!isProcessGroupAlive(pgid)) return true;

  if (process.platform === 'win32') {
    if (expectedStartTime) return false;
    await new Promise<void>((resolve) => {
      try {
        const killer = spawn('taskkill', ['/pid', String(pgid), '/T', '/F'], {
          stdio: 'ignore',
          shell: false,
        });
        killer.on('error', () => resolve());
        killer.on('close', () => resolve());
      } catch {
        resolve();
      }
    });
    return !isProcessGroupAlive(pgid);
  }

  try {
    process.kill(-pgid, 'SIGTERM');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return true;
  }

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const graceDeadline = Date.now() + Math.max(50, graceMs);
  while (Date.now() < graceDeadline) {
    if (!isProcessGroupAlive(pgid)) return true;
    if (expectedStartTime) {
      const graceStatus = classifyProcessGroupIdentitySync(pgid, expectedStartTime);
      if (graceStatus === 'gone' || graceStatus === 'reused') return true;
    }
    await sleep(25);
  }

  // Round 6 P0: Re-verify OS process group identity immediately before escalating to SIGKILL
  // so a rapid exit + PGID reuse during the grace window can NEVER receive SIGKILL.
  if (expectedStartTime) {
    const preKillStatus = classifyProcessGroupIdentitySync(pgid, expectedStartTime);
    if (preKillStatus === 'gone' || preKillStatus === 'reused') return true;
    if (preKillStatus !== 'match') return false;
  }

  try {
    process.kill(-pgid, 'SIGKILL');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return true;
  }

  const killDeadline = Date.now() + 1_000;
  while (Date.now() < killDeadline) {
    if (!isProcessGroupAlive(pgid)) return true;
    if (expectedStartTime) {
      const postKillStatus = classifyProcessGroupIdentitySync(pgid, expectedStartTime);
      if (postKillStatus === 'gone' || postKillStatus === 'reused') return true;
    }
    await sleep(25);
  }
  if (expectedStartTime) {
    const finalStatus = classifyProcessGroupIdentitySync(pgid, expectedStartTime);
    return finalStatus === 'gone' || finalStatus === 'reused';
  }
  return !isProcessGroupAlive(pgid);
}

export interface SupervisedCommandResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  ok: boolean;
  timedOut: boolean;
  aborted: boolean;
  /**
   * True iff the child's process group (or Windows process) was confirmed gone before resolving.
   * POSIX supervisors await confirmation without a post-kill success deadline.
   */
  terminated: boolean;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

function killProcessTree(
  pid: number | undefined,
  signal: 'SIGTERM' | 'SIGKILL',
  child: ReturnType<typeof spawn>,
): void {
  if (process.platform === 'win32') {
    if (pid) {
      try {
        const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          shell: false,
        });
        killer.on('error', () => {});
        killer.unref();
      } catch {
        // ignore
      }
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    return;
  }

  if (pid) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to direct child kill if process group no longer exists
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

/**
 * Shared bounded process-tree supervisor (D18, H6, R2-1):
 * - Always spawns with `shell: false`.
 * - On POSIX uses `detached: true` so timeouts/aborts signal the entire process group (`-pid`).
 * - Escalates `SIGTERM` -> `SIGKILL` after 1s and awaits tree termination before resolving.
 * - Bounds captured stdout/stderr bytes so verbose processes cannot exhaust memory.
 * - Treats signal exits (`code === null` or `signal !== null`), timeouts, and aborts as failures (`ok: false`).
 */
export function executeSupervisedCommand(
  params: SupervisedCommandOptions,
): Promise<SupervisedCommandResult> {
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = params.argv;
    if (!cmd) {
      reject(new Error('Cannot execute supervised command with empty argv.'));
      return;
    }

    const isPosix = process.platform !== 'win32';
    const maxCapture = params.maxCaptureBytes ?? 256 * 1024;
    const useStdinPipe = params.stdin !== undefined;
    const guarded = params.parentDeathGuard ? spawnNativeGuarded(cmd, args, { cwd: params.cwd, env: params.env }, true, useStdinPipe) : undefined;
    const child = guarded?.child ?? spawn(cmd, args, {
      cwd: params.cwd, env: params.env, shell: false, detached: isPosix,
      stdio: [useStdinPipe ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const spawnIdentity =
      isPosix && child.pid ? readProcessGroupIdentitySync(child.pid) : null;
    let spawnCallbackFailed = false;
    if (child.pid && params.onSpawn) {
      try {
        params.onSpawn(child.pid);
      } catch {
        // Losing durable recovery ownership must stop execution before delivering board input.
        spawnCallbackFailed = true;
      }
    }
    if (!spawnCallbackFailed) guarded?.start();
    if (useStdinPipe && child.stdin && !spawnCallbackFailed) {
      child.stdin.on('error', () => {
        // ignore EPIPE / ERR_STREAM_DESTROYED if child exits before reading all stdin
      });
      try {
        if (params.keepStdinOpen) child.stdin.write(params.stdin, 'utf8');
        else child.stdin.end(params.stdin, 'utf8');
      } catch {
        // ignore write errors on immediately-closed pipe
      }
    }

    const stdoutDecoder = new StringDecoder('utf8');
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;

    let timedOut = false;
    let aborted = false;
    let terminating = false;
    let escalationDone = !isPosix;
    let childExited = false;
    let childClosed = false;
    let closeCode: number | null = null;
    let closeSignal: NodeJS.Signals | null = null;
    let settled = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let pipeCloseTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanupTimers = () => {
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (pipeCloseTimer) clearTimeout(pipeCloseTimer);
      if (params.signal) {
        params.signal.removeEventListener('abort', onAbort);
      }
    };

    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const terminated = isPosix
        ? isGroupConfirmedGone()
        : !child.pid || !isProcessGroupAlive(child.pid);
      const ok = terminated && !timedOut && !aborted && code === 0 && signal === null;
      resolve({
        code,
        signal,
        ok,
        timedOut,
        aborted,
        terminated,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
      });
    };

    const forceClosePipes = (code: number | null, signal: NodeJS.Signals | null) => {
      try {
        child.stdout?.destroy();
      } catch {
        // ignore
      }
      try {
        child.stderr?.destroy();
      } catch {
        // ignore
      }
      finish(code, signal);
    };

    const schedulePipeDeadline = (
      ms: number,
      code: number | null,
      signal: NodeJS.Signals | null,
    ) => {
      if (pipeCloseTimer) return;
      pipeCloseTimer = setTimeout(() => {
        forceClosePipes(code, signal);
      }, ms);
      pipeCloseTimer.unref();
    };

    const completeEscalation = (fallbackSignal: NodeJS.Signals) => {
      // Shutdown must await kernel-confirmed termination. No elapsed deadline grants success
      // or releases durable ownership while a process group may still be working.
      if (isPosix && !isGroupConfirmedGone()) {
        killTimer = setTimeout(() => completeEscalation(fallbackSignal), 25);
        return;
      }
      escalationDone = true;
      if (childClosed) {
        finish(closeCode, closeSignal);
      } else {
        schedulePipeDeadline(1_000, null, fallbackSignal);
      }
    };

    const isOriginalGroupStillAlive = (): 'alive' | 'gone' => {
      if (!child.pid) return 'gone';
      if (!isProcessGroupAlive(child.pid)) return 'gone';
      if (!childExited) {
        // Before `child` emits exit/reap, POSIX kernels keep `child.pid` pinned to our child.
        return 'alive';
      }
      if (!spawnIdentity) {
        // If `child` exited and we never captured its OS start identity, refuse to signal a
        // potentially recycled PGID.
        return 'gone';
      }
      const status = classifyProcessGroupIdentitySync(child.pid, spawnIdentity.startTime);
      if (status === 'gone' || status === 'reused') return 'gone';
      return 'alive';
    };

    /**
     * Separate confirmation check from signaling eligibility (P1 #4):
     * If `child` exited without a captured `spawnIdentity` while a process group with `child.pid`
     * is still alive, we refuse to blindly SIGKILL it and keep waiting instead of claiming
     * termination was confirmed.
     */
    const isGroupConfirmedGone = (): boolean => {
      if (!child.pid) return true;
      if (!isProcessGroupAlive(child.pid)) return true;
      if (!childExited) return false;
      if (!spawnIdentity) return false;
      const status = classifyProcessGroupIdentitySync(child.pid, spawnIdentity.startTime);
      return status === 'gone' || status === 'reused';
    };

    const terminateTree = (reason: 'timeout' | 'abort') => {
      if (reason === 'timeout') timedOut = true;
      if (reason === 'abort') aborted = true;
      if (terminating) return;
      terminating = true;

      if (isPosix && isOriginalGroupStillAlive() === 'gone') {
        completeEscalation('SIGTERM');
        return;
      }

      killProcessTree(child.pid, 'SIGTERM', child);
      if (!isPosix) {
        escalationDone = true;
        schedulePipeDeadline(1_000, null, 'SIGKILL');
        return;
      }

      escalationDone = false;
      const graceDeadline = Date.now() + 1_000;

      // Round 7 P0: Poll during the SIGTERM grace window and stop immediately once our process
      // group exits so we NEVER send a blind delayed SIGKILL to a recycled PGID.
      const pollGrace = () => {
        if (settled) return;
        if (isOriginalGroupStillAlive() === 'gone') {
          completeEscalation('SIGTERM');
          return;
        }
        if (Date.now() < graceDeadline) {
          killTimer = setTimeout(pollGrace, 25);
          return;
        }

        // Re-check immediately before escalating to SIGKILL so a recycled PGID is never signaled.
        if (isOriginalGroupStillAlive() === 'alive') {
          killProcessTree(child.pid, 'SIGKILL', child);
        } else {
          completeEscalation('SIGTERM');
          return;
        }

        completeEscalation('SIGKILL');
      };

      killTimer = setTimeout(pollGrace, 25);
    };

    const onAbort = () => {
      terminateTree('abort');
    };

    if (spawnCallbackFailed) terminateTree('abort');
    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
      } else {
        params.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (terminating) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      try { params.onStdout?.(stdoutDecoder.write(buf), value => { if (value === null) child.stdin?.end(); else child.stdin?.write(value); }); } catch { terminateTree('abort'); return; }
      if (stdoutBytes >= maxCapture) {
        stdoutTruncated = true;
        return;
      }
      const remaining = maxCapture - stdoutBytes;
      if (buf.byteLength > remaining) {
        stdoutChunks.push(buf.subarray(0, remaining));
        stdoutBytes += remaining;
        stdoutTruncated = true;
      } else {
        stdoutChunks.push(buf);
        stdoutBytes += buf.byteLength;
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (terminating) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (stderrBytes >= maxCapture) {
        stderrTruncated = true;
        return;
      }
      const remaining = maxCapture - stderrBytes;
      if (buf.byteLength > remaining) {
        stderrChunks.push(buf.subarray(0, remaining));
        stderrBytes += remaining;
        stderrTruncated = true;
      } else {
        stderrChunks.push(buf);
        stderrBytes += buf.byteLength;
      }
    });

    timeoutTimer = setTimeout(() => {
      terminateTree('timeout');
    }, Math.max(1, params.timeoutMs));
    timeoutTimer.unref();

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(err);
    });

    child.on('exit', (code, signal) => {
      childExited = true;
      if (terminating && escalationDone) {
        schedulePipeDeadline(1_000, code, signal);
      }
    });

    child.on('close', (code, signal) => {
      childClosed = true;
      closeCode = code;
      closeSignal = signal;
      if (!terminating && isPosix && !isGroupConfirmedGone()) {
        // A successful parent exit does not imply its detached helpers stopped.
        terminateTree('abort');
      } else if (!terminating || escalationDone) {
        finish(code, signal);
      }
    });
  });
}
